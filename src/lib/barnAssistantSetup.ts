/**
 * Conversational Barn Office setup. Anna prefills what Stayblz already knows,
 * gathers the rest, and applies horses, clients, shares, rates, and a schedule
 * only after the owner confirms one review card. Stripe identity and bank details
 * stay on Stripe's pages. Invites are a separate confirm.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError, rpc } from "./billing/errors";
import { saveSchedule } from "./barnAssistantSchedules";
import { smsOn } from "./features";
import { createClientInvite } from "./clientInvites";
import { paymentProvider } from "./billing/provider";
import { siteOrigin } from "./site";
import { loadPublicHorseFacts } from "./stayblzAiPublicFacts";
import { looksLikeOwnerQuestion, isReadOnlyBillingQuery } from "./barnAssistantPlan";

type Row = Record<string, unknown>;

export type SetupHorse = { name: string; breed?: string };
export type SetupClient = { name: string; email?: string; phone?: string; horseName?: string; shareBps?: number };
export type SetupDraft = {
  step: string;
  profile: { legalName: string; email: string; phone: string; termsDays: number; invoicePrefix: string; statementName: string };
  horses: SetupHorse[];
  clients: SetupClient[];
  rates: { boardCents: number | null; dayRateCents: number | null; trainingCents: number | null };
  schedule: { dayOfMonth: number; category: string; unitCents: number | null };
  reminders: { minDays: number };
  nominationsNote: string;
};

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function missing(error: { code?: string; message?: string } | null) {
  if (!schemaMissing(error)) return false;
  warnOnce("barn-setup-schema", "[barn-assistant] setup table is not available yet.");
  return true;
}

function emptyDraft(): SetupDraft {
  return {
    step: "profile",
    profile: { legalName: "", email: "", phone: "", termsDays: 15, invoicePrefix: "BR", statementName: "" },
    horses: [],
    clients: [],
    rates: { boardCents: null, dayRateCents: null, trainingCents: null },
    schedule: { dayOfMonth: 1, category: "board", unitCents: null },
    reminders: { minDays: 15 },
    nominationsNote: "",
  };
}

function moneyCents(raw: string) {
  const match = raw.match(/\$\s*(\d+(?:\.\d{1,2})?)/);
  return match ? Math.round(Number(match[1]) * 100) : null;
}

export function parseHorseList(raw: string): SetupHorse[] {
  const horses: SetupHorse[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n|,|;/)) {
    const name = line.replace(/^[\s\-*0-9.]+/, "").replace(/\s+/g, " ").trim();
    if (name.length < 2 || name.length > 80) continue;
    if (/^(horse|name|owner|client|email|share)$/i.test(name)) continue;
    if (looksLikeOwnerQuestion(name) || isReadOnlyBillingQuery(name)) continue;
    if (/\?/.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    horses.push({ name });
    if (horses.length >= 80) break;
  }
  return horses;
}

export function parseClientCsv(raw: string): SetupClient[] {
  const clients: SetupClient[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const parts = line.split(",").map((part) => part.trim()).filter(Boolean);
    if (parts.length < 1) continue;
    if (/^(horse|name|owner|client)$/i.test(parts[0])) continue;
    const horseName = parts.length >= 3 ? parts[0] : undefined;
    const name = parts.length >= 3 ? parts[1] : parts[0];
    const email = parts.find((part) => part.includes("@"));
    const share = parts.find((part) => /^\d{1,3}%?$/.test(part));
    const shareBps = share ? Math.round(Number(share.replace("%", "")) * 100) : 10000;
    if (!name || name.length > 120) continue;
    clients.push({ name, email, horseName, shareBps: shareBps >= 1 && shareBps <= 10000 ? shareBps : 10000 });
    if (clients.length >= 80) break;
  }
  return clients;
}

async function prefill(stableId: string, userId: string, email: string): Promise<SetupDraft> {
  const draft = emptyDraft();
  const [{ data: stable }, { data: merchant }, horses, clients, ownerHorses] = await Promise.all([
    supabase.from("member_stables").select("name").eq("id", stableId).maybeSingle(),
    supabase.from("billing_merchants").select("legal_name,email,phone,terms_days,invoice_prefix,statement_name,charges_enabled").eq("stable_id", stableId).maybeSingle(),
    supabase.from("member_horses").select("inventory").eq("stable_id", stableId).limit(200),
    supabase.from("billing_clients").select("name,email,phone").eq("stable_id", stableId).eq("archived", false).limit(200),
    supabase.from("owner_horses").select("name,breed").eq("owner_id", userId).limit(80),
  ]);
  draft.profile.legalName = text(merchant?.legal_name) || text(stable?.name);
  draft.profile.email = text(merchant?.email) || email;
  draft.profile.phone = text(merchant?.phone);
  draft.profile.termsDays = Number(merchant?.terms_days) || 15;
  draft.profile.invoicePrefix = text(merchant?.invoice_prefix) || "BR";
  draft.profile.statementName = text(merchant?.statement_name) || draft.profile.legalName.slice(0, 22).toUpperCase();
  const names = new Set<string>();
  for (const row of horses.data ?? []) {
    const name = text((row.inventory as { horseName?: string } | null)?.horseName);
    if (name && !names.has(name.toLowerCase())) {
      names.add(name.toLowerCase());
      draft.horses.push({ name });
    }
  }
  for (const row of ownerHorses.data ?? []) {
    const name = text(row.name);
    if (name && !names.has(name.toLowerCase())) {
      names.add(name.toLowerCase());
      draft.horses.push({ name, breed: text(row.breed) || undefined });
    }
  }
  for (const row of clients.data ?? []) {
    draft.clients.push({ name: text(row.name), email: text(row.email) || undefined, phone: text(row.phone) || undefined });
  }
  return draft;
}

export async function savedSetup(stableId: string) {
  const { data, error } = await supabase.from("barn_assistant_setup").select("draft,step").eq("stable_id", stableId).maybeSingle();
  if (error && !missing(error)) throw error;
  if (data?.draft && typeof data.draft === "object") {
    return { ...(data.draft as SetupDraft), step: text(data.step) || (data.draft as SetupDraft).step || "profile" };
  }
  return null;
}

export async function loadSetup(stableId: string, userId: string, email: string) {
  return (await savedSetup(stableId)) ?? prefill(stableId, userId, email);
}

export async function saveSetup(stableId: string, userId: string, draft: SetupDraft) {
  const { error } = await supabase.from("barn_assistant_setup").upsert(
    { stable_id: stableId, user_id: userId, step: draft.step, draft, updated_at: new Date().toISOString() },
    { onConflict: "stable_id" },
  );
  if (error) {
    if (missing(error)) throw new BillingError(503, "assistant_unavailable", "Barn setup isn't ready yet.");
    throw error;
  }
}

function reviewSummary(draft: SetupDraft) {
  const horses = draft.horses.map((horse) => horse.name).join(", ") || "none yet";
  const clients = draft.clients.map((client) => client.name).join(", ") || "none yet";
  const board = draft.rates.boardCents ? `$${(draft.rates.boardCents / 100).toFixed(2)} board` : "board rate not set";
  const day = draft.rates.dayRateCents ? `$${(draft.rates.dayRateCents / 100).toFixed(2)} day rate` : "day rate not set";
  return [
    `Barn: ${draft.profile.legalName || "not set"}`,
    `Invoice email: ${draft.profile.email || "not set"}`,
    `Payment terms: ${draft.profile.termsDays} days`,
    `Horses: ${horses}`,
    `Owners: ${clients}`,
    `Rates: ${board}; ${day}`,
    draft.schedule.unitCents ? `Bill on day ${draft.schedule.dayOfMonth} for ${draft.schedule.category}` : "No monthly schedule yet",
    `Late reminders after ${draft.reminders.minDays} days`,
    "Stripe identity and bank details stay on Stripe's pages.",
    "Client invites are not sent from this card.",
  ].join("\n");
}

export async function continueSetup(input: {
  stableId: string;
  userId: string;
  email: string;
  message: string;
}): Promise<{ reply: string; draft: SetupDraft; review: boolean; navigateTo: string | null }> {
  const draft = await loadSetup(input.stableId, input.userId, input.email);
  const message = input.message.trim();
  const lower = message.toLowerCase();

  if (looksLikeOwnerQuestion(message) || isReadOnlyBillingQuery(message)) {
    return {
      reply: "Barn setup is still in progress. Ask the billing question again if you want the books, or send the next setup answer when you are ready.",
      draft,
      review: false,
      navigateTo: null,
    };
  }

  if (/\b(photo|picture|whiteboard|paper list)\b/.test(lower)) {
    const parsed = parseHorseList(message.replace(/\b(photo|picture|whiteboard|paper list|here is|here's)\b/gi, " "));
    if (parsed.length) {
      const seen = new Set(draft.horses.map((horse) => horse.name.toLowerCase()));
      for (const horse of parsed) {
        if (!seen.has(horse.name.toLowerCase())) draft.horses.push(horse);
      }
    }
    draft.step = "horses";
    await saveSetup(input.stableId, input.userId, draft);
    return {
      reply: parsed.length
        ? `I read ${parsed.map((horse) => horse.name).join(", ")} from the whiteboard list. Say done when the horses are in, or send another photo or list.`
        : "Upload the whiteboard photo and type or paste the names you see, one per line. I will add those horses to the setup list. A photo alone is kept with the setup note.",
      draft,
      review: false,
      navigateTo: null,
    };
  }

  const lookup = message.match(/\b(?:look up|pull|find)\s+([A-Za-z0-9][A-Za-z0-9 '.-]{1,60})/i);
  if (lookup) {
    const name = lookup[1].replace(/\b(from stayblz|from equibase|on stayblz)\b/gi, "").trim();
    try {
      const found = await loadPublicHorseFacts({ name });
      const horseName = String(found.suggestions?.horseName?.value || name);
      if (!draft.horses.some((horse) => horse.name.toLowerCase() === horseName.toLowerCase())) {
        draft.horses.push({ name: horseName });
      }
      draft.step = "horses";
      await saveSetup(input.stableId, input.userId, draft);
      const sire = found.suggestions?.sire?.value ? ` Sire ${found.suggestions.sire.value}.` : "";
      return {
        reply: found.facts.length || found.suggestions?.sire
          ? `I found ${horseName} in Stayblz racing data.${sire} I added that horse to the setup list. Say done when the horses are in.`
          : `I did not find ${name} in Stayblz racing data. Paste the name if you still want it on the barn list.`,
        draft,
        review: false,
        navigateTo: null,
      };
    } catch {
      return {
        reply: `I could not look up ${name} just now. Paste the horse name and I will add it.`,
        draft,
        review: false,
        navigateTo: null,
      };
    }
  }

  if (draft.step === "profile" || /\b(barn name|invoice email|terms)\b/.test(lower) || /@/.test(message)) {
    if (draft.step === "setup" || /\bset up my barn\b/.test(lower) || draft.step === "profile") {
      const email = message.match(/[^\s@]+@[^\s@]+\.[^\s@]+/)?.[0];
      if (email) draft.profile.email = email.toLowerCase();
      const terms = message.match(/\b(\d{1,3})\s*days?\b/);
      if (terms) draft.profile.termsDays = Math.min(120, Number(terms[1]));
      if (!/@/.test(message) && message.length > 2 && message.length < 100 && !/\b(set up|horse|client|owner|csv)\b/i.test(message) && !looksLikeOwnerQuestion(message)) {
        draft.profile.legalName = message.slice(0, 100);
      }
      if (!draft.profile.legalName || !draft.profile.email) {
        draft.step = "profile";
        await saveSetup(input.stableId, input.userId, draft);
        return {
          reply: `I'll set up ${draft.profile.legalName || "this barn"}. I have invoice email ${draft.profile.email || "not yet"}. Send the barn name if it should change, the invoice email, and payment terms in days. Late fees are not a Stayblz setting; terms are the due date.`,
          draft,
          review: false,
          navigateTo: null,
        };
      }
      draft.step = "horses";
    }
  }

  if (draft.step === "horses" || /\b(horse|csv|paste)\b/.test(lower)) {
    const parsed = message.includes(",") && message.includes("\n") ? [] : parseHorseList(message);
    if (parsed.length && !/\bset up my barn\b/i.test(message)) {
      const seen = new Set(draft.horses.map((horse) => horse.name.toLowerCase()));
      for (const horse of parsed) {
        if (!seen.has(horse.name.toLowerCase())) draft.horses.push(horse);
      }
    }
    if (draft.horses.length && (/\b(done|next|that's all|thats all)\b/.test(lower) || parsed.length === 0)) {
      draft.step = "clients";
    } else {
      draft.step = "horses";
      await saveSetup(input.stableId, input.userId, draft);
      const pulled = draft.horses.length ? ` I already found ${draft.horses.map((horse) => horse.name).join(", ")}.` : "";
      return {
        reply: `Next, the horses.${pulled} Paste names, one per line, or say done. I can also pull horses already on this barn or on your Stayblz horse list.`,
        draft,
        review: false,
        navigateTo: null,
      };
    }
  }

  if (draft.step === "clients" || /\b(owner|client|csv)\b/.test(lower)) {
    if (message.includes(",") || message.includes("\n")) {
      const parsed = parseClientCsv(message);
      for (const client of parsed) {
        if (!draft.clients.some((row) => row.name.toLowerCase() === client.name.toLowerCase())) draft.clients.push(client);
      }
    }
    if (draft.clients.length && (/\b(done|next|that's all|thats all)\b/.test(lower) || !message.includes(","))) {
      if (/\b(done|next|that's all|thats all)\b/.test(lower) || draft.clients.length) draft.step = "rates";
    }
    if (draft.step === "clients") {
      await saveSetup(input.stableId, input.userId, draft);
      return {
        reply: "Now the owners. Paste a CSV: horse, owner, share, email. Example: Golden Gate, Ada Lovelace, 50%, ada@example.test. Partners can total 100%. Say done when the list is in.",
        draft,
        review: false,
        navigateTo: null,
      };
    }
  }

  if (draft.step === "rates") {
    const cents = moneyCents(message);
    if (cents && /\bboard\b/.test(lower)) draft.rates.boardCents = cents;
    else if (cents && /\b(day rate|day-rate|training)\b/.test(lower)) draft.rates.dayRateCents = cents;
    else if (cents && !draft.rates.boardCents) draft.rates.boardCents = cents;
    if (draft.rates.boardCents || /\b(done|next|skip)\b/.test(lower)) draft.step = "schedule";
    else {
      await saveSetup(input.stableId, input.userId, draft);
      return {
        reply: "What is monthly board per horse, and the day rate or training rate? Example: board $800, day rate $95. Vet, farrier, and shipping stay pass-through charges you add when the bill arrives.",
        draft,
        review: false,
        navigateTo: null,
      };
    }
  }

  if (draft.step === "schedule") {
    const cents = moneyCents(message) ?? draft.rates.boardCents;
    if (cents) draft.schedule.unitCents = cents;
    if (/\b1st|first\b/.test(lower)) draft.schedule.dayOfMonth = 1;
    if (draft.schedule.unitCents || /\b(done|next|skip)\b/.test(lower)) draft.step = "reminders";
    else {
      await saveSetup(input.stableId, input.userId, draft);
      return {
        reply: "Should I bill owners on the 1st of each month? Say the day and the amount if board is not already set.",
        draft,
        review: false,
        navigateTo: null,
      };
    }
  }

  if (draft.step === "reminders") {
    const days = message.match(/\b(\d{1,3})\s*\+?\s*days?\b/);
    if (days) draft.reminders.minDays = Number(days[1]);
    draft.step = "review";
  }

  draft.step = "review";
  await saveSetup(input.stableId, input.userId, draft);
  return {
    reply: `Here is what I will create for ${draft.profile.legalName}. Nothing is saved until you confirm.\n${reviewSummary(draft)}`,
    draft,
    review: true,
    navigateTo: null,
  };
}

export function setupReviewSummary(draft: SetupDraft) {
  return reviewSummary(draft);
}

export async function applySetup(stableId: string, userId: string, draft: SetupDraft) {
  const created = { horses: 0, clients: 0, shares: 0, schedule: false, settings: false };
  if (draft.profile.legalName) {
    const { data: current } = await supabase.from("billing_merchants").select("stable_id").eq("stable_id", stableId).maybeSingle();
    const row = {
      stable_id: stableId,
      legal_name: draft.profile.legalName.slice(0, 120),
      email: draft.profile.email.slice(0, 254),
      phone: draft.profile.phone.slice(0, 40),
      terms_days: draft.profile.termsDays,
      invoice_prefix: (draft.profile.invoicePrefix || "BR").slice(0, 8).toUpperCase(),
      statement_name: (draft.profile.statementName || draft.profile.legalName).slice(0, 22).toUpperCase(),
      business_type: "company",
      updated_at: new Date().toISOString(),
    };
    const saved = current
      ? await supabase.from("billing_merchants").update(row).eq("stable_id", stableId)
      : await supabase.from("billing_merchants").insert({
          ...row,
          status: "active",
          charges_enabled: false,
          payouts_enabled: false,
          terms_accepted_at: new Date().toISOString(),
          terms_accepted_by: userId,
        });
    if (!saved.error) created.settings = true;
  }

  const horseIds = new Map<string, string>();
  const existing = await supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId).limit(500);
  for (const row of existing.data ?? []) {
    const name = text((row.inventory as { horseName?: string } | null)?.horseName);
    if (name) horseIds.set(name.toLowerCase(), String(row.id));
  }
  for (const horse of draft.horses) {
    if (horseIds.has(horse.name.toLowerCase())) continue;
    const inserted = await supabase
      .from("member_horses")
      .insert({
        stable_id: stableId,
        created_by: userId,
        inventory: { horseName: horse.name, breed: horse.breed || "" },
        tracking: {},
      })
      .select("id")
      .single();
    if (inserted.data?.id) {
      horseIds.set(horse.name.toLowerCase(), String(inserted.data.id));
      created.horses += 1;
    }
  }

  const clientIds = new Map<string, string>();
  const existingClients = await supabase.from("billing_clients").select("id,name").eq("stable_id", stableId).eq("archived", false);
  for (const row of existingClients.data ?? []) clientIds.set(text(row.name).toLowerCase(), String(row.id));
  for (const client of draft.clients) {
    if (clientIds.has(client.name.toLowerCase())) continue;
    const inserted = await supabase
      .from("billing_clients")
      .insert({
        stable_id: stableId,
        name: client.name.slice(0, 120),
        email: (client.email || "").slice(0, 254),
        phone: (client.phone || "").slice(0, 40),
        created_by: userId,
      })
      .select("id")
      .single();
    if (inserted.data?.id) {
      clientIds.set(client.name.toLowerCase(), String(inserted.data.id));
      created.clients += 1;
    }
  }

  const byHorse = new Map<string, { clientId: string; shareBps: number }[]>();
  for (const client of draft.clients) {
    if (!client.horseName) continue;
    const horseId = horseIds.get(client.horseName.toLowerCase());
    const clientId = clientIds.get(client.name.toLowerCase());
    if (!horseId || !clientId) continue;
    const list = byHorse.get(horseId) ?? [];
    list.push({ clientId, shareBps: client.shareBps || 10000 });
    byHorse.set(horseId, list);
  }
  for (const [horseId, owners] of byHorse) {
    const total = owners.reduce((sum, owner) => sum + owner.shareBps, 0);
    if (total > 10000) continue;
    try {
      await rpc(supabase, "billing_set_owners", { p_stable: stableId, p_horse: horseId, p_owners: owners });
      created.shares += owners.length;
    } catch {
      /* A share that cannot be saved stays for the owner to fix in Clients. */
    }
  }

  if (draft.schedule.unitCents) {
    await saveSchedule({
      stableId,
      userId,
      dayOfMonth: draft.schedule.dayOfMonth,
      category: draft.schedule.category,
      unitCents: draft.schedule.unitCents,
    });
    created.schedule = true;
  }

  draft.step = "stripe";
  await saveSetup(stableId, userId, draft);
  return created;
}

export async function markSetupDone(stableId: string, userId: string, draft: SetupDraft) {
  draft.step = "done";
  await saveSetup(stableId, userId, draft);
}

export async function stripeHandoff(stableId: string) {
  const { data: merchant } = await supabase.from("billing_merchants").select("account_ref,charges_enabled,email,legal_name").eq("stable_id", stableId).maybeSingle();
  if (merchant?.charges_enabled) {
    return { ready: true, url: null as string | null, note: "Stripe already says this barn can take payments." };
  }
  if (!merchant?.account_ref) {
    return {
      ready: false,
      url: `${siteOrigin()}/workspace/billing/settings`,
      note: "Have the barn's legal name, invoice email, and the owner's ID and bank ready. Open Settings, save those details, then finish Stripe on Stripe's own pages. I cannot enter identity or bank details for you.",
    };
  }
  try {
    const url = await paymentProvider().onboardingLink({
      merchantRef: String(merchant.account_ref),
      returnUrl: `${siteOrigin()}/workspace/billing/settings?onboarding=done`,
      refreshUrl: `${siteOrigin()}/workspace/billing/settings?onboarding=again`,
    });
    return {
      ready: false,
      url: url || `${siteOrigin()}/workspace/billing/settings`,
      note: "Have the owner's ID and the barn bank account ready. Stripe collects those on its own pages. Come back here when you are done and I will pick up.",
    };
  } catch {
    return {
      ready: false,
      url: `${siteOrigin()}/workspace/billing/settings`,
      note: "Open Settings to finish Stripe. Have the owner's ID and bank details ready.",
    };
  }
}

function sameText(left: string, right: string) {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

export async function inviteDraftClients(stableId: string, userId: string, draft: SetupDraft) {
  const sent: { name: string; ok: boolean; note: string }[] = [];
  const wanted = Array.isArray(draft?.clients) ? draft.clients : [];
  if (!wanted.length) return { sent, draft };
  const { data: clients } = await supabase.from("billing_clients").select("id,name,email,phone").eq("stable_id", stableId).eq("archived", false);
  const rows = clients ?? [];
  const invited = new Set<string>();
  for (const target of wanted) {
    const email = text(target.email).toLowerCase();
    const name = text(target.name);
    const client = rows.find((row) => {
      if (invited.has(String(row.id))) return false;
      if (email) return sameText(text(row.email), email);
      return !!name && sameText(text(row.name), name);
    });
    if (!client) {
      sent.push({ name: name || email, ok: false, note: "That client from the review card was not found in this barn." });
      continue;
    }
    invited.add(String(client.id));
    const result = await createClientInvite({
      stableId,
      clientId: String(client.id),
      invitedBy: userId,
      channel: text(client.email) ? "email" : text(client.phone) && smsOn() ? "sms" : "link",
      name: text(client.name),
      email: text(client.email),
      phone: text(client.phone),
    });
    sent.push({
      name: text(client.name),
      ok: result.ok === true,
      note: result.ok ? "Invite prepared." : "error" in result ? String(result.error) : "Invite was not sent.",
    });
  }
  return { sent, draft };
}
