/**
 * Stayblz pedigree. A name that matches more than one horse is a chooser, not a guess.
 */
import { supabase } from "./supabase";
import { auctionNameKey } from "./auction/facts";

export const PEDIGREE_SOURCES = ["formfav", "user_confirmed", "papers", "existing_stayblz", "wikidata"] as const;
export type PedigreeSource = (typeof PEDIGREE_SOURCES)[number];

const CONFIDENCE: Record<PedigreeSource, number> = {
  user_confirmed: 90,
  papers: 80,
  formfav: 60,
  existing_stayblz: 50,
  wikidata: 40,
};

export type PedigreeChoice = {
  name: string;
  sire: string;
  dam: string;
  foalYear: number | null;
  breed: string;
  hipId?: string;
};

export type PedigreeInput = {
  name: string;
  sire: string;
  dam: string;
  foalYear: number | null;
  breed: string;
  source: PedigreeSource;
  sourceRef?: string;
};

type Row = {
  id: string;
  name: string;
  sire: string;
  dam: string;
  foal_year: number | null;
  breed: string;
  source: string;
  confidence: number;
  confirmations: number;
};

function clip(value: string, max = 120) {
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

export function pedigreeChoice(row: { name: string; sire: string; dam: string; foal_year: number | null; breed: string; hipId?: string | null }): PedigreeChoice {
  const choice: PedigreeChoice = {
    name: row.name,
    sire: row.sire,
    dam: row.dam,
    foalYear: row.foal_year,
    breed: row.breed,
  };
  if (row.hipId) choice.hipId = row.hipId;
  return choice;
}

export async function savePedigree(input: PedigreeInput): Promise<string | null> {
  const name = clip(input.name);
  const sire = clip(input.sire);
  const dam = clip(input.dam);
  if (name.length < 2) return null;
  const nameKey = auctionNameKey(name);
  const sireKey = auctionNameKey(sire);
  const damKey = auctionNameKey(dam);
  const found = await supabase
    .from("horses_pedigree")
    .select("id,confidence,source")
    .eq("name_key", nameKey)
    .eq("sire_key", sireKey)
    .eq("dam_key", damKey)
    .eq("breed", input.breed || "")
    .eq("foal_year", input.foalYear ?? 0)
    .maybeSingle();
  // foal year null is stored as a real null, and the identity index uses 0. Match both.
  let id = found.data?.id as string | undefined;
  if (!id && input.foalYear == null) {
    const open = await supabase.from("horses_pedigree").select("id,confidence,source").eq("name_key", nameKey).eq("sire_key", sireKey).eq("dam_key", damKey).eq("breed", input.breed || "").is("foal_year", null).maybeSingle();
    id = open.data?.id as string | undefined;
  }
  const confidence = CONFIDENCE[input.source];
  if (!id) {
    const inserted = await supabase.from("horses_pedigree").insert({
      name,
      name_key: nameKey,
      sire,
      sire_key: sireKey,
      dam,
      dam_key: damKey,
      foal_year: input.foalYear,
      breed: input.breed || "",
      source: input.source,
      confidence,
    }).select("id").single();
    if (inserted.error || !inserted.data) return null;
    id = inserted.data.id as string;
  } else if ((found.data?.confidence ?? 0) < confidence) {
    await supabase.from("horses_pedigree").update({ source: input.source, confidence, updated_at: new Date().toISOString() }).eq("id", id);
  }
  await supabase.from("horses_pedigree_sources").upsert({
    pedigree_id: id,
    source: input.source,
    source_ref: (input.sourceRef ?? "").slice(0, 200),
    detail: {},
  }, { onConflict: "pedigree_id,source,source_ref", ignoreDuplicates: true });
  return id;
}

export async function pedigreeByName(name: string): Promise<Row[]> {
  const key = auctionNameKey(name);
  if (key.length < 2) return [];
  const found = await supabase.from("horses_pedigree").select("id,name,sire,dam,foal_year,breed,source,confidence,confirmations").eq("name_key", key).limit(20);
  if (found.error) throw new Error("The pedigree could not be read.");
  return (found.data ?? []) as Row[];
}

export async function pedigreeChoices(name: string): Promise<PedigreeChoice[]> {
  const rows = await pedigreeByName(name);
  return rows.map((row) => pedigreeChoice(row));
}

export async function suggestParent(side: "sire" | "dam", query: string): Promise<string[]> {
  const key = auctionNameKey(query);
  if (key.length < 2) return [];
  const column = side === "dam" ? "dam_key" : "sire_key";
  const label = side === "dam" ? "dam" : "sire";
  const found = await supabase.from("horses_pedigree").select(label).ilike(column, `${key}%`).limit(40);
  if (found.error) throw new Error("The pedigree could not be read.");
  const names = new Set<string>();
  for (const row of found.data ?? []) {
    const value = String((row as Record<string, string>)[label] ?? "").trim();
    if (value) names.add(value);
  }
  return [...names].slice(0, 8);
}

export async function confirmPedigree(userId: string, pedigreeId: string): Promise<{ confirmations: number; already: boolean } | null> {
  const horse = await supabase.from("horses_pedigree").select("id").eq("id", pedigreeId).maybeSingle();
  if (horse.error) throw new Error("The pedigree could not be read.");
  if (!horse.data) return null;
  const existing = await supabase.from("horses_pedigree_confirmations").select("user_id").eq("pedigree_id", pedigreeId).eq("user_id", userId).maybeSingle();
  if (existing.error) throw new Error("The pedigree could not be read.");
  if (!existing.data) {
    const inserted = await supabase.from("horses_pedigree_confirmations").insert({ pedigree_id: pedigreeId, user_id: userId });
    if (inserted.error) throw new Error("The confirmation could not be saved.");
  }
  const count = await supabase.from("horses_pedigree_confirmations").select("user_id", { count: "exact", head: true }).eq("pedigree_id", pedigreeId);
  const confirmations = count.count ?? 0;
  await supabase.from("horses_pedigree").update({
    confirmations,
    source: "user_confirmed",
    confidence: Math.min(100, CONFIDENCE.user_confirmed + Math.max(0, confirmations - 1)),
    updated_at: new Date().toISOString(),
  }).eq("id", pedigreeId);
  return { confirmations, already: !!existing.data };
}

export type StayblzHorse = { id: string; name: string; sire: string; dam: string; foaled_year: number | null; breed: string; kind: "racing" | "owner" };

export function stayblzPedigree(row: StayblzHorse): PedigreeInput | null {
  if (!String(row.name ?? "").trim() || !String(row.sire ?? "").trim() || !String(row.dam ?? "").trim()) return null;
  return {
    name: row.name,
    sire: row.sire,
    dam: row.dam,
    foalYear: row.foaled_year,
    breed: row.breed || "",
    source: "existing_stayblz",
    sourceRef: `${row.kind}:${row.id}`,
  };
}

export type WikiHorse = { name: string; sire: string; dam: string; birth: string | null; id: string };

export function wikidataPedigree(row: WikiHorse): PedigreeInput | null {
  if (!row.name.trim() || !row.sire.trim() || !row.dam.trim()) return null;
  const year = row.birth ? Number(row.birth.slice(0, 4)) : null;
  return {
    name: row.name,
    sire: row.sire,
    dam: row.dam,
    foalYear: year != null && year >= 1900 && year <= 2100 ? year : null,
    breed: "TB",
    source: "wikidata",
    sourceRef: row.id,
  };
}

export const WIKIDATA_QUERY = `
SELECT ?horse ?horseLabel ?sireLabel ?damLabel ?birth WHERE {
  ?horse wdt:P31 wd:Q2066237;
         wdt:P22 ?sire;
         wdt:P25 ?dam.
  OPTIONAL { ?horse wdt:P569 ?birth. }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
}
LIMIT 25`.trim();

export const WIKIDATA_AGENT = "StayblzPedigree/1.0 (https://stayblz.com; pedigree seed)";

export function horsesFromWikidata(body: unknown): WikiHorse[] {
  const bindings = (body as { results?: { bindings?: Record<string, { value?: string }>[] } })?.results?.bindings ?? [];
  return bindings.flatMap((row) => {
    const id = row.horse?.value?.split("/").pop() ?? "";
    const name = row.horseLabel?.value ?? "";
    const sire = row.sireLabel?.value ?? "";
    const dam = row.damLabel?.value ?? "";
    if (!id || !name || !sire || !dam) return [];
    return [{ id, name, sire, dam, birth: row.birth?.value ?? null }];
  });
}
