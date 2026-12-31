/**
 * Race-day owner recap. Finish, notes, and an optional photo name stay on the recap.
 * Start costs become unbilled charges only after the barn confirms.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError } from "./billing/errors";
import { escapeHtml, sendTransactionalEmail, stayblzEmailHtml } from "./transactionalEmail";
import { deliverText, SmsError } from "./smsDelivery";
import { smsAvailable } from "./sms";
import { siteOrigin } from "./site";

export type StartCost = { category: "race_fees" | "jockey" | "transport" | "other"; description: string; amountCents: number };

function missing(error: { code?: string; message?: string } | null) {
  if (!schemaMissing(error)) return false;
  warnOnce("barn-race-recap", "[race-recap] table is not available yet.");
  return true;
}

function horseName(inventory: unknown) {
  return String((inventory as { horseName?: string } | null)?.horseName ?? "Horse");
}

export function normalizeStartCosts(raw: unknown): StartCost[] {
  if (!Array.isArray(raw)) return [];
  const costs: StartCost[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    const amountCents = Number(item.amountCents);
    if (!Number.isInteger(amountCents) || amountCents < 1) continue;
    const category = item.category === "jockey" || item.category === "transport" || item.category === "other" ? item.category : "race_fees";
    const description = String(item.description ?? "").trim().slice(0, 200) || "Start cost";
    costs.push({ category, description, amountCents });
  }
  return costs;
}

export async function previewRaceRecap(stableId: string, input: {
  horseId: string;
  raceDate: string;
  track: string;
  finish: string;
  notes: string;
  photoName: string;
  startCosts: unknown;
}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.raceDate)) throw new BillingError(400, "invalid_input", "Use the race date, like 2026-12-01.");
  const { data: horse } = await supabase.from("member_horses").select("id,inventory").eq("id", input.horseId).eq("stable_id", stableId).maybeSingle();
  if (!horse) throw new BillingError(404, "not_found", "That horse is not in this barn.");
  const startCosts = normalizeStartCosts(input.startCosts);
  const name = horseName(horse.inventory);
  const finish = input.finish.trim().slice(0, 40) || "Finish not entered";
  return {
    horseId: input.horseId,
    horseName: name,
    raceDate: input.raceDate,
    track: input.track.trim().slice(0, 80),
    finish,
    notes: input.notes.trim().slice(0, 500),
    photoName: input.photoName.trim().slice(0, 180),
    startCosts,
    startCostCents: startCosts.reduce((sum, row) => sum + row.amountCents, 0),
    note: `${name} finished ${finish}${input.track.trim() ? ` at ${input.track.trim()}` : ""} on ${input.raceDate}. Start costs become unbilled charges after you confirm. Nothing is sent.`,
  };
}

export async function saveRaceRecap(stableId: string, userId: string, input: {
  horseId: string;
  raceDate: string;
  track: string;
  finish: string;
  notes: string;
  photoName: string;
  startCosts: unknown;
  confirm: boolean;
}) {
  if (input.confirm !== true) throw new BillingError(400, "confirm_required", "Confirm the race recap before it is saved.");
  const preview = await previewRaceRecap(stableId, input);
  const chargeIds: string[] = [];
  for (const cost of preview.startCosts) {
    const inserted = await supabase.from("billing_charges").insert({
      stable_id: stableId,
      horse_id: preview.horseId,
      horse_name: preview.horseName.slice(0, 120),
      category: cost.category,
      description: `${preview.raceDate} ${preview.track} ${cost.description}`.trim().slice(0, 200),
      quantity: 1,
      unit_cents: cost.amountCents,
      amount_cents: cost.amountCents,
      service_on: preview.raceDate,
      status: "unbilled",
      created_by: userId,
    }).select("id").single();
    if (inserted.error || !inserted.data?.id) {
      if (chargeIds.length) await supabase.from("billing_charges").delete().eq("stable_id", stableId).in("id", chargeIds).eq("status", "unbilled");
      throw inserted.error ?? new BillingError(500, "race_recap_failed", "The start cost could not be saved.");
    }
    chargeIds.push(String(inserted.data.id));
  }
  const saved = await supabase.from("barn_race_recaps").insert({
    stable_id: stableId,
    horse_id: preview.horseId,
    race_date: preview.raceDate,
    track: preview.track,
    finish: preview.finish,
    notes: preview.notes,
    photo_name: preview.photoName,
    start_costs: preview.startCosts,
    charge_ids: chargeIds,
    created_by: userId,
  }).select("id").single();
  if (saved.error) {
    if (chargeIds.length) await supabase.from("billing_charges").delete().eq("stable_id", stableId).in("id", chargeIds).eq("status", "unbilled");
    if (missing(saved.error)) throw new BillingError(503, "race_recap_unavailable", "Race recaps aren't ready yet.");
    throw saved.error;
  }
  const delivery = await notifyRaceRecapOwners(stableId, userId, preview);
  return { id: String(saved.data.id), ...preview, chargeIds, delivery };
}

function recapText(preview: { horseName: string; raceDate: string; track: string; finish: string; notes: string; startCostCents: number }, barn: string) {
  const where = preview.track ? ` at ${preview.track}` : "";
  const notes = preview.notes ? ` ${preview.notes}` : "";
  const costs = preview.startCostCents ? ` Start costs ${(preview.startCostCents / 100).toFixed(2)} are on the barn bill.` : "";
  return `${barn}: ${preview.horseName} finished ${preview.finish}${where} on ${preview.raceDate}.${notes}${costs}`;
}

async function notifyRaceRecapOwners(stableId: string, userId: string, preview: {
  horseId: string;
  horseName: string;
  raceDate: string;
  track: string;
  finish: string;
  notes: string;
  startCostCents: number;
}) {
  const emailed: string[] = [];
  const texted: string[] = [];
  const skipped: string[] = [];
  try {
    const [{ data: stable }, { data: shares }] = await Promise.all([
      supabase.from("member_stables").select("name").eq("id", stableId).maybeSingle(),
      supabase.from("billing_horse_owners").select("client_id").eq("stable_id", stableId).eq("horse_id", preview.horseId),
    ]);
    const barn = String(stable?.name ?? "Your barn").trim() || "Your barn";
    const clientIds = [...new Set((shares ?? []).map((row) => String(row.client_id)).filter(Boolean))];
    if (!clientIds.length) return { emailed, texted, skipped: ["No owner share is on this horse."] };
    const { data: clients } = await supabase.from("billing_clients").select("id,name,email,phone").eq("stable_id", stableId).in("id", clientIds);
    const body = recapText(preview, barn);
    for (const client of clients ?? []) {
      const email = String(client.email ?? "").trim().toLowerCase();
      const name = String(client.name ?? "there").trim() || "there";
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254) {
        const sent = await sendTransactionalEmail({
          to: email,
          subject: `${barn}: ${preview.horseName} finished ${preview.finish}`,
          text: `Hi ${name},\n\n${body}\n`,
          html: stayblzEmailHtml({
            preview: body,
            kicker: "Race recap",
            title: `${preview.horseName} finished ${preview.finish}`,
            bodyHtml: `<p style="margin:0 0 18px;font:15px/1.65 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;">Hi ${escapeHtml(name)}, ${escapeHtml(body)}</p>`,
            buttonLabel: "Open Stayblz",
            buttonUrl: `${siteOrigin()}/billing`,
            footer: "This race-night recap went only to the owners on this horse.",
          }),
        });
        if (sent.sent) emailed.push(String(client.id));
        else skipped.push(`${name}: email was not sent.`);
      } else {
        skipped.push(`${name}: no email on file.`);
      }
      const phone = String(client.phone ?? "").trim();
      if (phone && smsAvailable()) {
        try {
          await deliverText({ stableId, accountId: userId, clientId: String(client.id), to: phone, text: body });
          texted.push(String(client.id));
        } catch (error) {
          skipped.push(`${name}: ${error instanceof SmsError ? error.message : "text was not sent."}`);
        }
      } else if (phone) {
        skipped.push(`${name}: texting is off.`);
      }
    }
  } catch (error) {
    console.error("[race-recap] owner notice failed");
    skipped.push("Owner notice could not be sent.");
  }
  return { emailed, texted, skipped };
}

export async function listRaceRecaps(stableId: string, horseId: string) {
  const { data, error } = await supabase
    .from("barn_race_recaps")
    .select("id,race_date,track,finish,notes,photo_name,start_costs,charge_ids")
    .eq("stable_id", stableId)
    .eq("horse_id", horseId)
    .order("race_date", { ascending: false })
    .limit(40);
  if (error && missing(error)) return [];
  if (error) throw error;
  return (data ?? []).map((row) => ({
    id: String(row.id),
    raceDate: String(row.race_date).slice(0, 10),
    track: String(row.track ?? ""),
    finish: String(row.finish ?? ""),
    notes: String(row.notes ?? ""),
    photoName: String(row.photo_name ?? ""),
    startCosts: Array.isArray(row.start_costs) ? row.start_costs : [],
    billed: Array.isArray(row.charge_ids) && row.charge_ids.length > 0,
  }));
}
