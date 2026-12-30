/**
 * Gather stored horse facts, hip-index rows, and cited public lookup facts.
 * Official catalog PDFs are read only from sale-house hosts. Equibase is never fetched.
 */
import { createHash } from "node:crypto";
import { supabase } from "../supabase";
import { schemaMissing, warnOnce } from "../schemaGap";
import { auctionNameKey, blockedCatalogHost } from "../auction/facts";
import { catalogGet, CatalogFetchError } from "../auction/http";
import { isQhHouse } from "../auction/qhHouses";
import { databaseSource, type OfficialCatalogInput, type StoredCatalogFacts, type StoredDam } from "./generate";
import type { CatalogSource, HorseIdentity, HorseKind } from "./model";

export type HorseRecord = {
  kind: HorseKind;
  id: string;
  name: string;
  sire: string;
  dam: string;
  damSire: string;
  foalYear: number | null;
  sex: string;
  color: string;
  breed: string;
};

export type CatalogInputs = {
  horse: HorseRecord;
  identity: HorseIdentity;
  official: OfficialCatalogInput | null;
  officialUrl: string | null;
  facts: StoredCatalogFacts;
  inputHash: string;
};

type Row = Record<string, any>;

function text(value: unknown, max = 160): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function yearOf(value: unknown): number | null {
  const year = typeof value === "number" ? value : Number(value);
  return Number.isInteger(year) && year >= 1980 && year <= 2100 ? year : null;
}

function citationSource(citations: unknown, fallback: CatalogSource): CatalogSource {
  const rows = Array.isArray(citations) ? citations : [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const url = typeof (row as { url?: unknown }).url === "string" ? String((row as { url: string }).url) : "";
    const label = typeof (row as { label?: unknown }).label === "string" ? String((row as { label: string }).label) : fallback.label;
    if (url.startsWith("https://")) {
      try {
        if (blockedCatalogHost(new URL(url).hostname)) {
          return { kind: "public_citation", label, url };
        }
      } catch {
        continue;
      }
      return { kind: url.includes("keeneland") || url.includes("fasig") || url.includes("heritage") || url.includes("obs") ? "official_catalog" : "public_citation", label, url };
    }
  }
  return fallback;
}

async function quiet<T>(read: PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  try {
    const { data, error } = await read;
    if (error) {
      if (schemaMissing(error)) warnOnce("generated-catalog-inputs", "Generated catalog inputs skipped a missing table.");
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

export async function loadHorseRecord(kind: HorseKind, id: string): Promise<HorseRecord | null> {
  if (kind === "owner") {
    const row = await quiet<Row>(supabase.from("owner_horses").select("id,name,sire,dam,dam_sire,foaled_year,sex,color,breed").eq("id", id).maybeSingle());
    if (!row) return null;
    return {
      kind,
      id: row.id,
      name: text(row.name, 80),
      sire: text(row.sire, 80),
      dam: text(row.dam, 80),
      damSire: text(row.dam_sire, 80),
      foalYear: yearOf(row.foaled_year),
      sex: text(row.sex, 20),
      color: text(row.color, 40),
      breed: text(row.breed, 40),
    };
  }
  if (kind === "racing") {
    const row = await quiet<Row>(supabase.from("racing_horses").select("id,name,sire,dam,dam_sire,foaled_year,sex,color,breed").eq("id", id).maybeSingle());
    if (!row) return null;
    return {
      kind,
      id: row.id,
      name: text(row.name, 80),
      sire: text(row.sire, 80),
      dam: text(row.dam, 80),
      damSire: text(row.dam_sire, 80),
      foalYear: yearOf(row.foaled_year),
      sex: text(row.sex, 20),
      color: text(row.color, 40),
      breed: text(row.breed, 40),
    };
  }
  const row = await quiet<Row>(supabase.from("stayblz_horses").select("id,horse_name,sire,dam,foaled_year,sex").eq("id", id).maybeSingle());
  if (!row) return null;
  return {
    kind,
    id: row.id,
    name: text(row.horse_name, 80),
    sire: text(row.sire, 80),
    dam: text(row.dam, 80),
    damSire: "",
    foalYear: yearOf(row.foaled_year),
    sex: text(row.sex, 20),
    color: "",
    breed: "",
  };
}

async function findHip(horse: HorseRecord): Promise<Row | null> {
  const sireKey = auctionNameKey(horse.sire);
  const damKey = auctionNameKey(horse.dam);
  if (sireKey && damKey && horse.foalYear) {
    const rows = await quiet<Row[]>(
      supabase
        .from("auction_hip_index")
        .select("house,sale_code,sale_name,sale_date,hip,sire,dam,foaling_year,consignor,catalog_url,registered_name,breed")
        .eq("sire_key", sireKey)
        .eq("dam_key", damKey)
        .eq("foaling_year", horse.foalYear)
        .neq("catalog_url", "")
        .limit(8),
    );
    const named = (rows ?? []).find((row) => !horse.name || !row.registered_name || auctionNameKey(row.registered_name) === auctionNameKey(horse.name));
    if (named) return named;
    if (rows?.[0]) return rows[0];
  }
  if (horse.name) {
    const rows = await quiet<Row[]>(
      supabase
        .from("auction_hip_index")
        .select("house,sale_code,sale_name,sale_date,hip,sire,dam,foaling_year,consignor,catalog_url,registered_name,breed")
        .ilike("registered_name", horse.name)
        .neq("catalog_url", "")
        .limit(8),
    );
    const match = (rows ?? []).find((row) => {
      if (horse.sire && row.sire && auctionNameKey(row.sire) !== auctionNameKey(horse.sire)) return false;
      if (horse.dam && row.dam && auctionNameKey(row.dam) !== auctionNameKey(horse.dam)) return false;
      if (horse.foalYear && row.foaling_year && row.foaling_year !== horse.foalYear) return false;
      return true;
    });
    if (match) return match;
  }
  return null;
}

async function officialFromHip(horse: HorseRecord, hip: Row): Promise<OfficialCatalogInput | null> {
  const url = text(hip.catalog_url, 500);
  if (!url.startsWith("https://")) return null;
  try {
    if (blockedCatalogHost(new URL(url).hostname)) return null;
  } catch {
    return null;
  }
  let pdf: Buffer | null = null;
  let storedText = "";
  if (isQhHouse(String(hip.house))) {
    const page = await quiet<Row>(
      supabase.from("catalog_qh_pages").select("page_text,source_url").eq("house", hip.house).eq("sale_code", hip.sale_code).eq("hip", hip.hip).maybeSingle(),
    );
    storedText = text(page?.page_text, 100_000);
  }
  try {
    const file = await catalogGet(url, 15_000);
    if (file.status === 200 && file.body.subarray(0, 4).toString("latin1") === "%PDF") pdf = file.body;
    else if (file.status === 200 && !storedText) storedText = file.body.toString("utf8");
  } catch (error) {
    if (!(error instanceof CatalogFetchError)) {
      /* A busy catalog leaves the official page unread. The stored page stays incomplete. */
    }
  }
  if (!pdf && !storedText) {
    return {
      identity: { name: horse.name, sire: horse.sire, dam: horse.dam, foalYear: horse.foalYear },
      sourceUrl: url,
      sale: text(hip.sale_name, 160),
      hip: text(hip.hip, 12),
      house: text(hip.house, 40),
      saleDate: hip.sale_date ?? null,
      consignor: text(hip.consignor, 160),
    };
  }
  return {
    pdf,
    text: storedText,
    identity: { name: horse.name, sire: horse.sire, dam: horse.dam, foalYear: horse.foalYear },
    sourceUrl: url,
    sale: text(hip.sale_name, 160),
    hip: text(hip.hip, 12),
    house: text(hip.house, 40),
    saleDate: hip.sale_date ?? null,
    consignor: text(hip.consignor, 160),
  };
}

function money(cents: unknown): string {
  const n = typeof cents === "number" ? cents : Number(cents);
  if (!Number.isFinite(n) || n < 0) return "";
  return `$${Math.round(n / 100).toLocaleString("en-US")}`;
}

async function storedFacts(horse: HorseRecord, hip: Row | null): Promise<StoredCatalogFacts> {
  const identitySource = databaseSource(horse.kind === "owner" ? "owner_horses" : horse.kind === "racing" ? "racing_horses" : "stayblz_horses", "Stayblz horse record");
  const profile = horse.kind === "owner" ? await quiet<Row>(supabase.from("horse_public_profiles").select("*").eq("owner_horse_id", horse.id).maybeSingle()) : null;
  const summary = horse.kind === "owner" ? await quiet<Row>(supabase.from("horse_career_summaries").select("*").eq("owner_horse_id", horse.id).maybeSingle()) : null;
  const highlights = horse.kind === "owner" ? (await quiet<Row[]>(supabase.from("horse_career_highlights").select("*").eq("owner_horse_id", horse.id).limit(40))) ?? [] : [];
  const identityCite = citationSource(profile?.identity?.citations ?? profile?.citations, identitySource);
  const pedigreeCite = citationSource(profile?.pedigree?.citations ?? profile?.citations, identitySource);

  const pedigreeRows = Array.isArray(profile?.pedigree?.generations) ? profile.pedigree.generations : [];
  const pedigree = [
    { role: "sire", name: horse.sire || text(profile?.identity?.sire) || text(profile?.pedigree?.sire), year: "", source: pedigreeCite },
    { role: "dam", name: horse.dam || text(profile?.identity?.dam) || text(profile?.pedigree?.dam), year: "", source: pedigreeCite },
    { role: "damsire", name: horse.damSire || text(profile?.identity?.damsire) || text(profile?.pedigree?.damsire), year: "", source: pedigreeCite },
    ...pedigreeRows.map((row: Row) => ({ role: text(row.role, 20), name: text(row.name, 80), year: text(row.year, 8), source: pedigreeCite })),
  ].filter((row) => row.name);

  const sireAbout = text(profile?.sire_details?.about, 2000) || text(profile?.sire_details?.notableOffspring, 2000);
  const sireSource = citationSource(profile?.sire_details?.citations ?? profile?.citations, identitySource);
  const sireParagraph = sireAbout
    ? { text: sireAbout.startsWith("By ") ? sireAbout : `By ${horse.sire.toUpperCase()}. ${sireAbout}`, source: sireSource }
    : horse.sire
      ? { text: `By ${horse.sire.toUpperCase()}.`, source: identitySource }
      : null;

  const produceRows = Array.isArray(profile?.produce) ? profile.produce : [];
  const dams: StoredDam[] = [];
  if (horse.dam) {
    dams.push({
      generation: 1,
      name: horse.dam,
      by: horse.damSire,
      record: "",
      produce: produceRows
        .map((row: Row) => ({
          text: [row.year, row.name, row.sex, row.sire ? `by ${row.sire}` : "", row.note].filter(Boolean).join(" "),
          source: citationSource(row.citations ?? profile?.citations, identitySource),
        }))
        .filter((row: { text: string }) => row.text.trim()),
      source: identitySource,
    });
  }
  const generations = Array.isArray(profile?.pedigree?.generations) ? profile.pedigree.generations : [];
  const second = generations.find((row: Row) => /2nd dam|second dam|damdam|dd$/i.test(String(row.role ?? "")));
  const third = generations.find((row: Row) => /3rd dam|third dam|ddd$/i.test(String(row.role ?? "")));
  if (second?.name) dams.push({ generation: 2, name: text(second.name), by: text(second.by), record: text(second.record, 400), produce: [], source: pedigreeCite });
  if (third?.name) dams.push({ generation: 3, name: text(third.name), by: text(third.by), record: text(third.record, 400), produce: [], source: pedigreeCite });

  let raceRecord = null as StoredCatalogFacts["raceRecord"];
  if (summary && summary.starts != null) {
    const bits = [
      `${summary.starts} starts`,
      summary.wins != null ? `${summary.wins} wins` : "",
      summary.seconds != null ? `${summary.seconds} times 2nd` : "",
      summary.thirds != null ? `${summary.thirds} times 3rd` : "",
      money(summary.earnings_cents) ? `Earned ${money(summary.earnings_cents)}.` : "",
    ].filter(Boolean);
    const stakes = highlights.filter((row) => row.kind === "stakes" && row.text).map((row) => row.text);
    raceRecord = {
      text: [...bits, ...stakes].join(". "),
      source: citationSource(summary.citations, databaseSource("horse_career_summaries", "Stayblz career summary")),
    };
  }

  const produceRecord = produceRows.length
    ? {
        text: produceRows.map((row: Row) => [row.year, row.name, row.note].filter(Boolean).join(" ")).join(" "),
        source: citationSource(profile?.citations, identitySource),
      }
    : null;

  const sale = hip
    ? {
        sale: text(hip.sale_name, 160),
        hip: text(hip.hip, 12),
        consignor: text(hip.consignor, 160),
        barn: "",
        source: officialish(text(hip.catalog_url, 500), `${text(hip.sale_name, 160)} · Hip ${text(hip.hip, 12)}`),
      }
    : null;

  return {
    identity: {
      name: horse.name || text(profile?.identity?.name),
      sire: horse.sire || text(profile?.identity?.sire),
      dam: horse.dam || text(profile?.identity?.dam),
      foalYear: horse.foalYear ?? yearOf(profile?.identity?.foalYear),
    },
    sex: horse.sex || text(profile?.identity?.sex, 20),
    color: horse.color || text(profile?.identity?.color, 40),
    foaled: horse.foalYear ? String(horse.foalYear) : text(profile?.identity?.foalDate, 40),
    breed: horse.breed,
    sources: { identity: identityCite, pedigree: pedigreeCite },
    pedigree,
    sireParagraph,
    dams,
    raceRecord,
    produceRecord,
    sale,
    footer: [],
  };
}

function officialish(url: string, label: string): CatalogSource {
  if (url.startsWith("https://")) return { kind: "official_catalog", label, url };
  return databaseSource("auction_hip_index", label);
}

export function hashInputs(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function loadCatalogInputs(kind: HorseKind, id: string): Promise<CatalogInputs | null> {
  const horse = await loadHorseRecord(kind, id);
  if (!horse) return null;
  const hip = await findHip(horse);
  const official = hip ? await officialFromHip(horse, hip) : null;
  const facts = await storedFacts(horse, hip);
  const identity = {
    name: horse.name || facts.identity.name,
    sire: horse.sire || facts.identity.sire,
    dam: horse.dam || facts.identity.dam,
    foalYear: horse.foalYear ?? facts.identity.foalYear,
  };
  return {
    horse,
    identity,
    official,
    officialUrl: official?.sourceUrl ?? null,
    facts,
    inputHash: hashInputs({
      identity,
      hip: hip ? { house: hip.house, sale: hip.sale_code, hip: hip.hip, url: hip.catalog_url } : null,
      facts: {
        sire: facts.sireParagraph?.text ?? "",
        dams: facts.dams.map((dam) => dam.name),
        race: facts.raceRecord?.text ?? "",
        produce: facts.produceRecord?.text ?? "",
      },
    }),
  };
}

export async function listHorsesForCatalog(limit = 5000): Promise<{ kind: HorseKind; id: string }[]> {
  const out: { kind: HorseKind; id: string }[] = [];
  const owners = await quiet<Row[]>(supabase.from("owner_horses").select("id,name").limit(limit));
  for (const row of owners ?? []) {
    if (row?.id && text(row.name) && !/^pending\b/i.test(text(row.name))) out.push({ kind: "owner", id: row.id });
  }
  const racing = await quiet<Row[]>(supabase.from("racing_horses").select("id,name").limit(limit));
  for (const row of racing ?? []) {
    if (row?.id && text(row.name)) out.push({ kind: "racing", id: row.id });
  }
  const saved = await quiet<Row[]>(supabase.from("stayblz_horses").select("id,horse_name").limit(limit));
  for (const row of saved ?? []) {
    if (row?.id && text(row.horse_name)) out.push({ kind: "stayblz", id: row.id });
  }
  return out;
}
