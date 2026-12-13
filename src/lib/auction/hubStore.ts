import { supabase } from "../supabase";
import { auctionNameKey } from "./facts";
import { queueHubAlert } from "./hubAlerts";
import type { HubHipDraft, HubSaleDraft, HubStatus } from "./hubParse";
import { findSubjectMatches } from "./match";

const EVENT_WORDS: Record<string, string> = {
  catalog_posted: "The catalog is posted.",
  bidding_open: "Bidding is open.",
  starts_today: "The sale starts today.",
  results: "Results are posted.",
  hip_update: "This hip was updated.",
};

export async function saveHubSale(sale: HubSaleDraft, origin: "crawl" | "manual" | "csv") {
  let lookup = supabase.from("hub_sales").select("id,status").eq("company", sale.company).eq("name", sale.name);
  lookup = sale.startDate ? lookup.eq("start_date", sale.startDate) : lookup.is("start_date", null);
  const existing = await lookup.maybeSingle();
  if (existing.error) throw existing.error;
  const fields = {
    company: sale.company,
    name: sale.name,
    breed: sale.breed,
    start_date: sale.startDate,
    end_date: sale.endDate,
    sessions: sale.sessions,
    location: sale.location,
    format: sale.format,
    catalog_url: sale.catalogUrl,
    hip_count: sale.hipCount,
    status: sale.status,
    source_url: sale.sourceUrl,
    origin,
    updated_at: new Date().toISOString(),
  };
  if (existing.data) {
    const updated = await supabase.from("hub_sales").update(fields).eq("id", existing.data.id).select("id,status").single();
    if (updated.error || !updated.data) throw updated.error ?? new Error("sale");
    if (existing.data.status !== sale.status) await tellSaleWatchers(updated.data.id, sale.name, existing.data.status as HubStatus, sale.status);
    return updated.data.id as string;
  }
  const inserted = await supabase.from("hub_sales").insert(fields).select("id").single();
  if (inserted.error || !inserted.data) throw inserted.error ?? new Error("sale");
  return inserted.data.id as string;
}

async function tellSaleWatchers(saleId: string, name: string, from: HubStatus, to: HubStatus) {
  const event = to === "in_progress" ? "starts_today" : to === "catalog_posted" || to === "bidding_open" || to === "results" ? to : "";
  if (!event || from === to) return;
  const { data } = await supabase.from("hub_watches").select("account_id,events").eq("sale_id", saleId).limit(500);
  for (const watch of data ?? []) {
    if (!(watch.events ?? []).includes(event)) continue;
    await queueHubAlert({
      accountId: watch.account_id,
      targetKey: `sale:${saleId}`,
      line: `${name}: ${EVENT_WORDS[event]}`,
      link: `/auctions/${saleId}`,
    });
  }
}

export async function saveHubHip(saleId: string, breed: "TB" | "QH", hip: HubHipDraft) {
  const fields = {
    sale_id: saleId,
    hip: hip.hip,
    horse_name: hip.horseName.slice(0, 80),
    sex: hip.sex.slice(0, 20),
    foaling_year: hip.year,
    sire: hip.sire.slice(0, 80),
    dam: hip.dam.slice(0, 80),
    consignor: hip.consignor.slice(0, 160),
    link_url: hip.linkUrl,
    name_key: auctionNameKey(hip.horseName),
    sire_key: auctionNameKey(hip.sire),
    dam_key: auctionNameKey(hip.dam),
  };
  const existing = await supabase.from("hub_hips").select("id").eq("sale_id", saleId).eq("hip", hip.hip).maybeSingle();
  if (existing.error) throw existing.error;
  const saved = existing.data
    ? await supabase.from("hub_hips").update(fields).eq("id", existing.data.id).select("id").single()
    : await supabase.from("hub_hips").insert(fields).select("id").single();
  if (saved.error || !saved.data) throw saved.error ?? new Error("hip");
  const matches = await findSubjectMatches({
    id: saved.data.id,
    breed,
    nameKey: fields.name_key,
    year: hip.year,
    sireKey: fields.sire_key,
    damKey: fields.dam_key,
    registrationKey: "",
  });
  const winner = matches.find((row) => row.confirmed);
  if (winner) {
    const column = winner.kind === "stallion" ? "stallion_id" : winner.kind === "owner_horse" ? "owner_horse_id" : "horse_id";
    await supabase.from("hub_hips").update({ [column]: winner.id }).eq("id", saved.data.id);
  }
  for (const row of matches.filter((item) => !item.confirmed)) {
    const column = row.kind === "stallion" ? "stallion_id" : row.kind === "owner_horse" ? "owner_horse_id" : "horse_id";
    const prior = await supabase.from("hip_matches").select("id,confirmed").eq("hub_hip_id", saved.data.id).eq(column, row.id).maybeSingle();
    if (prior.data?.confirmed) continue;
    if (!prior.data) {
      await supabase.from("hip_matches").insert({ hub_hip_id: saved.data.id, [column]: row.id, score: row.score, method: row.method, confirmed: false });
    }
  }
  return saved.data.id as string;
}
