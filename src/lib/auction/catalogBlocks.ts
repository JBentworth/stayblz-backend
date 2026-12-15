/**
 * Sire paragraphs and dam sections saved once and reused.
 * A page is still built from catalog words. These rows only remember those words.
 * Nothing here writes a user account or a horse record.
 */
import { supabase } from "../supabase";
import { catalogHead } from "./http";
import { refreshCatalogSources } from "./catalogRefresh";
import { catalogSireDamBlocksOn } from "../features";
import { auctionNameKey } from "./facts";
import {
  buildOwnCatalog,
  catalogSort,
  isSaleUpdateNote,
  produceRecord,
  type BuiltCatalog,
  type BuiltSection,
  type BuiltSpan,
} from "./catalogBuild";

export type StoredSpan = { text: string; bold: boolean; italic: boolean };

type SireRow = {
  sire_key: string;
  sire: string;
  body: string;
  spans: StoredSpan[];
  source_url: string;
  source_date: string;
  sort_date: string;
  fetched_at: string;
  provenance: string;
  relation: string;
};

type DamRow = SireRow & { dam_key: string; dam: string; generation: number };

const HOUSES = ["fasig", "fasig-digital", "keeneland", "obs", "heritage", "ruidoso", "nmhb", "losalamitos"] as const;

export function blocksActive(): boolean {
  return catalogSireDamBlocksOn();
}

function sortOf(fetchedAt: string, url: string): string {
  const iso = fetchedAt.match(/^(20\d{2}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  return catalogSort({ sale_date: null, sale_name: fetchedAt, catalog_url: url }).slice(0, 20);
}

/** Catalog wording only. A sale-update line is not part of the stored paragraph. */
function catalogBody(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !isSaleUpdateNote(line))
    .join("\n")
    .trim();
}

function spansOf(section: BuiltSection): StoredSpan[] {
  const spans = section.lines.flatMap((line) => line.spans);
  return (spans.length ? spans : [{ text: section.text, bold: false, italic: false }]).map((span) => ({
    text: span.text,
    bold: span.bold === true,
    italic: span.italic === true,
  }));
}

function generationOf(id: string): number | null {
  if (id === "produce") return 0;
  const match = id.match(/^dam-([1-4])$/);
  return match ? Number(match[1]) : null;
}

function sectionId(generation: number): string {
  return generation === 0 ? "produce" : `dam-${generation}`;
}

function sectionLabel(generation: number): string {
  if (generation === 0) return "Produce record";
  return generation === 1 ? "1st dam" : generation === 2 ? "2nd dam" : generation === 3 ? "3rd dam" : "4th dam";
}

function asSection(id: string, label: string, body: string, spans: StoredSpan[], sourceUrl: string, fetchedAt: string, from: string): BuiltSection {
  const runs: BuiltSpan[] = spans.length ? spans : [{ text: body, bold: false, italic: false }];
  return {
    id,
    label,
    text: body,
    lines: [{ text: body, caps: false, kind: "lead", spans: runs }],
    missing: sourceUrl ? "" : "Not verified against a catalog page.",
    asOf: "",
    source: { sourceUrl, fetchedAt, from, citation: from },
  };
}

/** The sire paragraph and each dam section on a page that was already built. */
export function blocksFromCatalog(built: BuiltCatalog, parents: { sire: string; dam: string }): { sire: SireRow | null; dams: DamRow[] } {
  const sireName = parents.sire.trim();
  const damName = parents.dam.trim();
  const sireKey = auctionNameKey(sireName);
  const damKey = auctionNameKey(damName);
  const sireText = catalogBody(built.sections.find((section) => section.id === "sire")?.text ?? "");
  const sire = sireText.length > 40 ? built.sections.find((section) => section.id === "sire") : undefined;
  const sireRow = sire && sireKey.length >= 2
    ? {
        sire_key: sireKey,
        sire: sireName,
        body: sireText,
        spans: spansOf(sire),
        source_url: sire.source.sourceUrl,
        source_date: sire.source.fetchedAt.slice(0, 40),
        sort_date: sortOf(sire.source.fetchedAt, sire.source.sourceUrl),
        fetched_at: new Date().toISOString(),
        provenance: sire.source.from.slice(0, 400),
        relation: "sire_book",
      }
    : null;
  const dams: DamRow[] = [];
  if (damKey.length < 2) return { sire: sireRow, dams };
  for (const section of built.sections) {
    const generation = generationOf(section.id);
    const body = catalogBody(section.text);
    if (generation == null || body.length < 2 || isSaleUpdateNote(body)) continue;
    dams.push({
      dam_key: damKey,
      generation,
      dam: damName,
      sire_key: sireKey,
      sire: sireName,
      body,
      spans: spansOf(section),
      source_url: section.source.sourceUrl,
      source_date: section.source.fetchedAt.slice(0, 40),
      sort_date: sortOf(section.source.fetchedAt, section.source.sourceUrl),
      fetched_at: new Date().toISOString(),
      provenance: section.source.from.slice(0, 400),
      relation: "maternal_half",
    });
  }
  return { sire: sireRow, dams };
}

async function newer(table: "catalog_sire_blocks" | "catalog_dam_blocks", key: Record<string, string | number>, sortDate: string): Promise<boolean> {
  let query = supabase.from(table).select("sort_date");
  for (const [column, value] of Object.entries(key)) query = query.eq(column, value);
  const found = await query.maybeSingle();
  if (found.error || !found.data) return true;
  return sortDate >= String(found.data.sort_date ?? "");
}

/** Remember this page's sire paragraph and dam sections. No-op unless the flag is exactly "on". */
export async function rememberCatalogBlocks(built: BuiltCatalog, parents: { sire: string; dam: string }): Promise<void> {
  if (!blocksActive()) return;
  const blocks = blocksFromCatalog(built, parents);
  if (blocks.sire && await newer("catalog_sire_blocks", { sire_key: blocks.sire.sire_key }, blocks.sire.sort_date)) {
    const { sire_key, sire, body, spans, source_url, source_date, sort_date, fetched_at, provenance, relation } = blocks.sire;
    await supabase.from("catalog_sire_blocks").upsert({ sire_key, sire, body, spans, source_url, source_date, sort_date, fetched_at, provenance, relation }, { onConflict: "sire_key" });
  }
  for (const dam of blocks.dams) {
    if (!(await newer("catalog_dam_blocks", { dam_key: dam.dam_key, generation: dam.generation }, dam.sort_date))) continue;
    const { dam_key, generation, dam: damName, body, spans, source_url, source_date, sort_date, fetched_at, provenance, relation } = dam;
    await supabase.from("catalog_dam_blocks").upsert({ dam_key, generation, dam: damName, body, spans, source_url, source_date, sort_date, fetched_at, provenance, relation }, { onConflict: "dam_key,generation" });
  }
}

export async function loadSireBlock(sire: string): Promise<SireRow | null> {
  const key = auctionNameKey(sire);
  if (key.length < 2) return null;
  const found = await supabase.from("catalog_sire_blocks").select("*").eq("sire_key", key).maybeSingle();
  return found.data ? (found.data as SireRow) : null;
}

export async function loadDamBlocks(dam: string): Promise<DamRow[]> {
  const key = auctionNameKey(dam);
  if (key.length < 2) return [];
  const found = await supabase.from("catalog_dam_blocks").select("*").eq("dam_key", key).order("generation");
  return (found.data ?? []) as DamRow[];
}

/** An exact own page keeps every line it already has. A suggested page takes a newer block. */
function shouldFill(section: BuiltSection | undefined, blockSort: string, keepExact: boolean): boolean {
  const text = section?.text.trim() ?? "";
  if (!text) return true;
  if (keepExact) return false;
  const current = sortOf(section?.source.fetchedAt ?? "", section?.source.sourceUrl ?? "");
  return blockSort >= current;
}

/** A newer sale note is one dated line under the produce record. It does not replace the catalog paragraph. */
function attachProduceUpdate(sections: BuiltSection[], update: { text: string; sort: string; url: string; from: string }, put: (section: BuiltSection) => void) {
  const host = sections.find((section) => section.id === "produce" && catalogBody(section.text))
    ?? sections.find((section) => section.id === "dam-1" && catalogBody(section.text));
  const hostSort = sortOf(host?.source.fetchedAt ?? "", host?.source.sourceUrl ?? "");
  if (host && hostSort && update.sort < hostSort) return;
  const note = update.text.replace(/^Update · [^:\n]*:\s*/i, "").trim();
  if (!note || (host && host.text.includes(note.slice(0, 48)))) return;
  const text = produceRecord(host ? catalogBody(host.text) : "", [note], update.sort);
  if (host) {
    put({ ...host, text, lines: [{ text, caps: false, kind: "lead", spans: [{ text, bold: false, italic: false }] }] });
    return;
  }
  put(asSection("produce", "Produce record", text, [], update.url, update.sort, update.from));
}

/** A page for these parents. The horse's own words stay. A block fills a section that is still short. */
export function composeFromBlocks(input: {
  sire: string;
  dam: string;
  name?: string;
  own?: BuiltCatalog | null;
  sireBlock: SireRow | null;
  damBlocks: DamRow[];
}): BuiltCatalog | null {
  if (!input.own && !input.sireBlock && !input.damBlocks.length) return null;
  const page = input.own ?? buildOwnCatalog(
    [input.name || "", `By ${input.sire.toUpperCase()}`, "1st dam", `${input.dam.toUpperCase()}.`].filter(Boolean).join("\n"),
    { name: input.name || "", sourceUrl: "", fetchedAt: "", unnamed: !input.name },
  );
  const keepExact = !!input.own && input.own.identity !== "suggested";
  const sections = page.sections.map((section) => ({ ...section }));
  const put = (section: BuiltSection) => {
    const index = sections.findIndex((row) => row.id === section.id);
    if (index >= 0) sections[index] = section;
    else sections.push(section);
  };
  const updates: { text: string; sort: string; url: string; from: string }[] = [];
  if (input.sireBlock && !isSaleUpdateNote(input.sireBlock.body) && shouldFill(sections.find((section) => section.id === "sire"), input.sireBlock.sort_date, keepExact)) {
    const row = input.sireBlock;
    put(asSection("sire", "Sire", row.body, row.spans, row.source_url, row.source_date, row.provenance || row.sire));
  } else if (input.sireBlock && isSaleUpdateNote(input.sireBlock.body)) {
    updates.push({ text: input.sireBlock.body, sort: input.sireBlock.sort_date, url: input.sireBlock.source_url, from: input.sireBlock.provenance || input.sireBlock.sire });
  }
  for (const row of input.damBlocks) {
    if (isSaleUpdateNote(row.body)) {
      updates.push({ text: row.body, sort: row.sort_date, url: row.source_url, from: row.provenance || row.dam });
      continue;
    }
    const id = sectionId(row.generation);
    if (!shouldFill(sections.find((section) => section.id === id), row.sort_date, keepExact)) continue;
    put(asSection(id, sectionLabel(row.generation), row.body, row.spans, row.source_url, row.source_date, row.provenance || row.dam));
  }
  for (const update of updates) attachProduceUpdate(sections, update, put);
  for (const section of sections) {
    if (section.source.sourceUrl) continue;
    section.lines = section.lines.map((line) => ({ ...line, spans: line.spans.map((span) => ({ ...span, bold: false })) }));
    if (section.text.trim()) section.missing = section.missing || "Not verified against a catalog page.";
  }
  const order = ["sire", "dam-1", "dam-2", "dam-3", "dam-4", "produce", "race", "footer"];
  sections.sort((a, b) => (order.indexOf(a.id) < 0 ? 99 : order.indexOf(a.id)) - (order.indexOf(b.id) < 0 ? 99 : order.indexOf(b.id)));
  const composed = { ...page, sections, sectionSources: sections.map((section) => ({ section: section.label, relative: section.source.from, sourceUrl: section.source.sourceUrl })) };
  if (!input.own) {
    composed.identity = "suggested";
    composed.note = "Suggested match · Not verified";
    composed.title = input.name || `${input.sire} – ${input.dam}`;
  }
  return composed;
}

/** Read stored blocks and fill only the sections this page does not already have. */
export async function fillFromStoredBlocks(built: BuiltCatalog, parents: { sire: string; dam: string }): Promise<BuiltCatalog> {
  if (!blocksActive()) return built;
  const [sireBlock, damBlocks] = await Promise.all([loadSireBlock(parents.sire), loadDamBlocks(parents.dam)]);
  return composeFromBlocks({ ...parents, own: built, sireBlock, damBlocks }) ?? built;
}

export async function pageFromParents(sire: string, dam: string, name = ""): Promise<BuiltCatalog | null> {
  if (!blocksActive()) return null;
  const [sireBlock, damBlocks] = await Promise.all([loadSireBlock(sire), loadDamBlocks(dam)]);
  return composeFromBlocks({ sire, dam, name, own: null, sireBlock, damBlocks });
}

/** Copy blocks out of pages already stored. Does not download a sale file and does not touch user or horse rows. */
export async function backfillCatalogBlocks(limit = 200, offset = 0): Promise<number> {
  if (!blocksActive()) return 0;
  const found = await supabase.from("catalog_built_pages").select("query_key,payload").like("query_key", "stayblz:%").range(offset, offset + limit - 1);
  let saved = 0;
  for (const row of found.data ?? []) {
    const payload = row.payload as { built?: BuiltCatalog; subject?: { sire?: string; dam?: string } } | null;
    const built = payload?.built;
    const sire = payload?.subject?.sire ?? "";
    const dam = payload?.subject?.dam ?? "";
    if (!built?.sections || !sire || !dam) continue;
    await rememberCatalogBlocks(built, { sire, dam }).catch(() => undefined);
    saved += 1;
  }
  return saved;
}

/** Every stored catalog page, in batches. Not capped at one week's 200. */
export async function backfillAllCatalogBlocks(): Promise<number> {
  let saved = 0;
  for (let offset = 0; offset < 20000; offset += 100) {
    const batch = await backfillCatalogBlocks(100, offset);
    saved += batch;
    if (batch < 100) break;
  }
  return saved;
}

/** Suggested pages take the newest blocks. An exact own page is left as the builder wrote it. */
export async function recomposeStoredPages(): Promise<number> {
  if (!blocksActive()) return 0;
  let updated = 0;
  for (let offset = 0; offset < 20000; offset += 50) {
    const found = await supabase.from("catalog_built_pages").select("query_key,payload").like("query_key", "stayblz:%").range(offset, offset + 49);
    const rows = found.data ?? [];
    if (!rows.length) break;
    for (const row of rows) {
      const payload = row.payload as { built?: BuiltCatalog; subject?: { sire?: string; dam?: string } } | null;
      const built = payload?.built;
      const sire = payload?.subject?.sire ?? "";
      const dam = payload?.subject?.dam ?? "";
      if (!built || built.identity === "exact" || !sire || !dam) continue;
      const next = await fillFromStoredBlocks(built, { sire, dam });
      if (JSON.stringify(sectionBodies(next)) === JSON.stringify(sectionBodies(built))) continue;
      const saved = await supabase.from("catalog_built_pages").update({ payload: { ...payload, built: next } }).eq("query_key", row.query_key);
      if (!saved.error) updated += 1;
    }
    if (rows.length < 50) break;
  }
  return updated;
}

function sectionBodies(page: BuiltCatalog): string[] {
  return page.sections.map((section) => `${section.id}:${section.text}`);
}

const INDEX_COLS = "house,sale_code,sale_name,sale_date,hip,sire,dam,foaling_year,consignor,catalog_url,registered_name";

/** An indexed hip with this sire, dam, and foal year. That match is Found. */
export async function exactParentHip(sire: string, dam: string, year: number | null): Promise<Record<string, unknown> | null> {
  if (!year || year < 1980 || year > 2100) return null;
  const sireKey = auctionNameKey(sire);
  const damKey = auctionNameKey(dam);
  if (sireKey.length < 2 || damKey.length < 2) return null;
  const found = await supabase.from("auction_hip_index").select(INDEX_COLS).eq("sire_key", sireKey).eq("dam_key", damKey).eq("foaling_year", year).limit(8);
  if (found.error || !found.data?.length) return null;
  const rows = found.data as { sale_date?: string | null; catalog_url?: string }[];
  rows.sort((a, b) => String(a.sale_date ?? "").localeCompare(String(b.sale_date ?? "")));
  return (rows.find((row) => String(row.catalog_url ?? "").startsWith("https://")) ?? rows[0]) as Record<string, unknown>;
}

type RunRow = { house: string; status: "ok" | "failed" | "idle"; started_at: string; finished_at: string | null; detail: string; pages: number };

const memoryRuns: RunRow[] = [];

export async function recordBlockRun(house: string, status: RunRow["status"], detail: string, pages = 0): Promise<void> {
  const row: RunRow = { house, status, started_at: new Date().toISOString(), finished_at: new Date().toISOString(), detail: detail.slice(0, 500), pages };
  memoryRuns.push(row);
  if (memoryRuns.length > 40) memoryRuns.shift();
  if (!blocksActive()) return;
  await supabase.from("catalog_block_runs").insert(row).then(() => undefined, () => undefined);
}

export async function catalogBlockHealth(): Promise<{
  flag: "on" | "off";
  schedule: "weekly";
  sites: { house: string; parser: "ok" | "failed" | "idle"; lastOk: string | null; lastError: string | null; lastErrorText: string; pages: number }[];
}> {
  const rows: RunRow[] = [...memoryRuns];
  if (blocksActive()) {
    const found = await supabase.from("catalog_block_runs").select("house,status,started_at,finished_at,detail,pages").order("started_at", { ascending: false }).limit(80);
    for (const row of (found.data ?? []) as RunRow[]) rows.push(row);
  }
  const sites = HOUSES.map((house) => {
    const mine = rows.filter((row) => row.house === house).sort((a, b) => b.started_at.localeCompare(a.started_at));
    const ok = mine.find((row) => row.status === "ok");
    const failed = mine.find((row) => row.status === "failed");
    const latest = mine[0];
    return {
      house,
      parser: latest?.status ?? "idle",
      lastOk: ok?.finished_at ?? null,
      lastError: failed?.finished_at ?? null,
      lastErrorText: failed?.detail ?? "",
      pages: latest?.pages ?? 0,
    };
  });
  return { flag: blocksActive() ? "on" : "off", schedule: "weekly", sites };
}

let timer: ReturnType<typeof setInterval> | null = null;
let lastRun = 0;

/** Once a week, while the flag is exactly on. Tests and an off flag do not start it. */
export function startCatalogBlockSchedule(): boolean {
  if (!blocksActive() || process.env.NODE_ENV === "test" || process.env.CATALOG_BLOCK_SCHEDULE === "off") return false;
  if (timer) return true;
  timer = setInterval(() => {
    if (Date.now() - lastRun < 7 * 24 * 60 * 60 * 1000) return;
    lastRun = Date.now();
    void runCatalogBlockRefresh();
  }, 60 * 60 * 1000);
  timer.unref?.();
  return true;
}

const PROBES: { house: string; url: string }[] = [
  { house: "fasig", url: "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf" },
  { house: "fasig-digital", url: "https://digital.fasigtipton.com/sales/entry/9147/anonymity" },
  { house: "keeneland", url: "https://secure.keeneland.com/sales/k225/pdfs/114.pdf" },
  { house: "obs", url: "https://obscatalog.com/2026/149/228.pdf" },
  { house: "heritage", url: "https://heritageplace.com/sales_2024/QHY/SessionOne-Hips1-304.pdf" },
  { house: "ruidoso", url: "https://catalogs.robinglenn.com/Support/3010/SalePDF/RUI26SEL_web.pdf" },
  { house: "losalamitos", url: "https://www.losalamitosequinesale.com/pdfs/2026/catalog.pdf" },
];

async function probeSaleSites(): Promise<void> {
  for (const probe of PROBES) {
    try {
      const status = await catalogHead(probe.url);
      const ok = status === 200;
      await recordBlockRun(probe.house, ok ? "ok" : "failed", ok ? "Sample page answered" : status ? `HTTP ${status}` : "The sale site did not answer");
    } catch (error) {
      const message = error instanceof Error ? error.message : "The sale site did not answer";
      await recordBlockRun(probe.house, "failed", message);
    }
  }
}

export async function runCatalogBlockRefresh(): Promise<void> {
  if (!blocksActive()) return;
  const notes = await refreshCatalogSources().catch(() => []);
  for (const note of notes) await recordBlockRun(note.house, note.status, note.detail, note.pages);
  const pages = await backfillAllCatalogBlocks().catch(() => 0);
  const recomposed = await recomposeStoredPages().catch(() => 0);
  await recordBlockRun("all", "ok", "Refreshed blocks from stored pages", pages + recomposed);
  await probeSaleSites();
}
